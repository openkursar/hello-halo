import { expect, it } from 'vitest'
import { resolveModelAudioInput, describeModelVision } from '../../../src/shared/constants/model-capabilities'
import type { AISource } from '../../../src/shared/types/ai-sources'

const google = 'https://generativelanguage.googleapis.com/v1beta/openai'
const ali = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const workspace = 'https://ws-example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
function source(apiUrl: string, model: string, audioInput?: boolean): AISource {
  return { id: 'local', name: 'Local', provider: 'openai', authType: 'api-key', apiUrl, model,
    availableModels: [{ id: model, name: model, audioInput }], createdAt: '', updatedAt: '' }
}

it.each([
  [google, 'gemini-helium'], [google + '/chat/completions', 'gemini-4-carbon'], [google, 'gemini-4-neon'],
  [ali, 'qwen3.8-omni-flash'], [workspace + '/responses', 'qwen3.8-omni-flash'], [ali, 'qwen3.5-omni-plus'],
])('enables picture and sound for the documented route %s and %s unless disabled', (url, id) => {
  expect(describeModelVision(null, id)).toBe(true)
  expect(resolveModelAudioInput(source(url, id), id)).toBe(true)
  expect(resolveModelAudioInput(source(url, id, false), id)).toBe(false)
  expect(resolveModelAudioInput(source(url, id), id, 'anthropic_passthrough')).toBe(false)
  expect(resolveModelAudioInput(source('https://example.invalid/v1', id), id)).toBe(false)
})

it.each([
  [google + '/responses', 'gemini-helium'], [google.replace('.com/', '.com.example/'), 'gemini-helium'],
  [google.replace('https:', 'http:'), 'gemini-4-carbon'], [google, 'gemini-4-live-translate'],
  [ali, 'qwen4-max'], [ali + '/responses', 'qwen3.5-omni-flash'], [ali, 'qwen3-omni-flash'],
  [ali, 'qwen3.8-omni-flash-unrelated'], [workspace + '/custom', 'qwen3.8-omni-flash'],
])('does not infer audio from a similar endpoint or model: %s %s', (url, id) => {
  expect(resolveModelAudioInput(source(url, id), id)).toBe(false)
})
