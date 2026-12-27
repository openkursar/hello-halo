import { describe, expect, it } from 'vitest'
import {
  getAllProviderIds,
  getBuiltinProvider,
  getDefaultModel
} from '../../../src/shared/constants/providers'

describe('protocol entries', () => {
  it('carry no vendor model defaults', () => {
    for (const id of ['openai', 'anthropic'] as const) {
      expect(getBuiltinProvider(id)?.models ?? []).toEqual([])
      expect(getDefaultModel(id)).toBeUndefined()
    }
  })
})

describe('DeepSeek built-in provider', () => {
  it('defaults to the current official Flash id without advertising retired models', () => {
    expect(getDefaultModel('deepseek')).toBe('deepseek-flash')
    expect(getBuiltinProvider('deepseek')?.models?.map(model => model.id)).toEqual([
      'deepseek-flash', 'deepseek-v4-pro'
    ])
  })
})

describe('Atlas Cloud built-in provider', () => {
  it('registers an OpenAI-compatible provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('atlascloud')

    expect(provider).toMatchObject({
      id: 'atlascloud',
      authType: 'api-key',
      apiUrl: 'https://api.atlascloud.ai/v1',
      modelsUrl: 'https://api.atlascloud.ai/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('atlascloud')
  })

  it('defaults to the cheaper V4 Flash tier, matching the DeepSeek preset ordering', () => {
    expect(getDefaultModel('atlascloud')).toBe('deepseek-ai/deepseek-v4-flash')
    expect(getBuiltinProvider('atlascloud')?.models?.map(model => model.id)).toEqual([
      'deepseek-ai/deepseek-v4-flash',
      'deepseek-ai/deepseek-v4-pro',
      'qwen/qwen3.5-27b'
    ])
  })
})

describe('OrcaRouter built-in provider', () => {
  it('registers an OpenAI-compatible gateway provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('orcarouter')

    expect(provider).toMatchObject({
      id: 'orcarouter',
      authType: 'api-key',
      apiUrl: 'https://api.orcarouter.ai/v1',
      modelsUrl: 'https://api.orcarouter.ai/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('orcarouter')
  })

  it('defaults to a concrete flagship model, with the virtual auto router last', () => {
    expect(getDefaultModel('orcarouter')).toBe('openai/gpt-5.5')
    expect(getBuiltinProvider('orcarouter')?.models?.map(model => model.id)).toEqual([
      'openai/gpt-5.5',
      'google/gemini-3.5-flash',
      'anthropic/claude-opus-4.8',
      'grok/grok-4.3',
      'deepseek/deepseek-v4-pro',
      'minimax/minimax-m2.7',
      'qwen/qwen3.7-max',
      'orcarouter/auto'
    ])
  })
})

describe('Cheaper Inference built-in provider', () => {
  it('registers an OpenAI-compatible gateway provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('cheaperinference')

    expect(provider).toMatchObject({
      id: 'cheaperinference',
      authType: 'api-key',
      apiUrl: 'https://api.cheaperinference.com/v1',
      modelsUrl: 'https://api.cheaperinference.com/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('cheaperinference')
  })

  it('defaults to the mini tier, with bare model ids', () => {
    expect(getDefaultModel('cheaperinference')).toBe('gpt-5.4-mini')
    expect(getBuiltinProvider('cheaperinference')?.models?.map(model => model.id)).toEqual([
      'gpt-5.4-mini',
      'gpt-5.4',
      'claude-sonnet-5',
      'gemini-3.1-pro-preview',
      'deepseek-v4-flash'
    ])
  })
})

describe('Runcrate built-in provider', () => {
  it('registers an OpenAI-compatible provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('runcrate')

    expect(provider).toMatchObject({
      id: 'runcrate',
      authType: 'api-key',
      apiUrl: 'https://api.runcrate.ai/v1',
      modelsUrl: 'https://api.runcrate.ai/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('runcrate')
  })

  it('defaults to DeepSeek V4.1 Flash, with organization-prefixed model ids', () => {
    expect(getDefaultModel('runcrate')).toBe('deepseek-ai/DeepSeek-V4.1-Flash')
    expect(getBuiltinProvider('runcrate')?.models?.map(model => model.id)).toEqual([
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'moonshotai/Kimi-K2.6',
      'zai-org/GLM-5.3',
      'Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo',
      'openai/gpt-oss-120b'
    ])
  })
})

describe('GMI Cloud built-in provider', () => {
  it('registers an OpenAI-compatible provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('gmicloud')

    expect(provider).toMatchObject({
      id: 'gmicloud',
      name: 'GMI Cloud',
      authType: 'api-key',
      apiUrl: 'https://api.gmi-serving.com/v1',
      modelsUrl: 'https://api.gmi-serving.com/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('gmicloud')
  })

  it('defaults to DeepSeek V4.1 Flash, with vendor-prefixed model ids', () => {
    expect(getDefaultModel('gmicloud')).toBe('deepseek-ai/DeepSeek-V4.1-Flash')
    expect(getBuiltinProvider('gmicloud')?.defaultModel).toBe('deepseek-ai/DeepSeek-V4.1-Flash')
    expect(getBuiltinProvider('gmicloud')?.models?.map(model => model.id)).toEqual([
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'deepseek-ai/DeepSeek-V4-Pro',
      'zai-org/GLM-5.3',
      'moonshotai/kimi-k3',
      'MiniMaxAI/MiniMax-M3',
      'Qwen/Qwen3.8-Max'
    ])
  })
})

describe('MartLLM built-in provider', () => {
  it('registers an OpenAI-compatible provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('martllm')

    expect(provider).toMatchObject({
      id: 'martllm',
      authType: 'api-key',
      apiUrl: 'https://api.martllm.com/v1',
      modelsUrl: 'https://api.martllm.com/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('martllm')
  })

  it('defaults to DeepSeek V4.1 Flash, with vendor-prefixed model ids', () => {
    expect(getDefaultModel('martllm')).toBe('deepseek/deepseek-v4.1-flash')
    expect(getBuiltinProvider('martllm')?.models?.map(model => model.id)).toEqual([
      'deepseek/deepseek-v4.1-flash',
      'openai/gpt-6.1-sol',
      'google/gemini-3.1-pro-preview',
      'moonshotai/kimi-k3',
      'openai/gpt-6-luna',
      'z-ai/glm-5'
    ])
  })
})

describe('Standard Compute built-in provider', () => {
  it('registers an OpenAI-compatible gateway provider with dynamic model discovery', () => {
    const provider = getBuiltinProvider('standardcompute')

    expect(provider).toMatchObject({
      id: 'standardcompute',
      authType: 'api-key',
      apiUrl: 'https://api.stdcmpt.com/v1',
      modelsUrl: 'https://api.stdcmpt.com/v1/models',
      region: 'global'
    })
    expect(provider?.recommended).toBeUndefined()
    expect(getAllProviderIds()).toContain('standardcompute')
  })

  it('defaults to the routed StandardCompute model, with vendor-prefixed pinned ids', () => {
    expect(getDefaultModel('standardcompute')).toBe('StandardCompute')
    expect(getBuiltinProvider('standardcompute')?.models?.map(model => model.id)).toEqual([
      'StandardCompute',
      'anthropic/claude-sonnet-5.5',
      'openai/gpt-5.6-sol',
      'deepseek/deepseek-v4.1-flash',
      'z-ai/glm-5.3',
      'moonshotai/kimi-k3'
    ])
  })
})
