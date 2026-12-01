/**
 * Only models known to use tool search and the call wrapper reliably load
 * Halo SDK tools on demand; every other model gets all tools declared. The
 * match is fail-closed: an id that only resembles a listed family is off.
 */

import { describe, expect, it } from 'vitest'
import { supportsOnDemandToolLoading } from '../../../src/shared/constants/model-tool-loading'

const expectAll = (ids: string[], expected: boolean) => {
  for (const id of ids) expect(supportsOnDemandToolLoading(id), id).toBe(expected)
}

describe('supportsOnDemandToolLoading', () => {
  it('Claude: named families from version 4, a date segment is not a minor version', () => {
    expectAll([
      'claude-sonnet-4-6', 'claude-opus-4-8[1m]', 'anthropic/claude-sonnet-4-6', 'claude-haiku-4-5-20251001',
      'claude-sonnet-4-20250514', 'claude-opus-4', 'claude-sonnet-4.5', 'claude-sonnet-4-5@20250929',
      'claude-fable-5', 'claude-opus-5-5',
    ], true)
  })

  it('Claude lookalikes and earlier generations are off', () => {
    expectAll([
      'claude-3-5-sonnet-20241022', 'claude-3-7-sonnet', 'claude-haiku-3-5', 'claude-v1', 'claude-instant-1.2',
      'claude-2.1', 'claude-custom', 'claude-sonnet', 'claude-sonnet-latest', 'claude-sonnetx-4-6', 'custom-claude-sonnet-4-6',
      'claude-sonnet-4.fake',
    ], false)
  })

  it('GPT: version 5 and later with a token boundary, open-ended upward (gpt-50 is a future version, not a lookalike)', () => {
    expectAll(['gpt-5.4', 'gpt-6', 'gpt-7', 'gpt-5.3-codex', 'gpt-5', 'gpt-5-mini', 'gpt-5.4[1m]', 'gpt-50'], true)
  })

  it('GPT lookalikes and earlier generations are off', () => {
    expectAll(['gpt-4o', 'gpt-4.1', 'gpt-4o-mini', 'gpt-5o', 'gpt-5.fake', 'gpt-5.5garbage', 'gpt-oss-120b', 'chatgpt-4o-latest', 'my-gpt-5', 'gpt-'], false)
  })

  it('o-series: exactly o3 or o4, alone or followed by a dash', () => {
    expectAll(['o3', 'o3-mini', 'o3-pro', 'o4-mini', 'openai/o4-mini', 'o3[1m]', 'o4[1m]', 'o4-mini[1m]'], true)
    expectAll(['o30', 'o1', 'o1-mini', 'o5', 'omni', 'o3.5', 'o4x', 'vendor/proxy-o3'], false)
  })

  it('Gemini: version 2.5 and later with a token boundary', () => {
    expectAll(['gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemini-3-pro', 'gemini-3.1-flash', 'google/gemini-3-pro', 'gemini-4', 'gemini-2.5-pro[1m]'], true)
    expectAll(['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-25', 'gemini-2', 'gemini-3.x', 'gemini-exp-1206', 'gemini-pro'], false)
  })

  it('DeepSeek: version 4.1 and later with a token boundary', () => {
    expectAll(['deepseek-v4.1-flash', 'Pro/deepseek-ai/DeepSeek-V4.1', 'deepseek-v4.2', 'deepseek-v5', 'deepseek-v7-pro', 'deepseek-v4.1-flash[1m]'], true)
    expectAll([
      'deepseek-v4', 'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4.0', 'deepseek-v4.foo', 'deepseek-v4.1x', 'deepseek-v3.2',
      'deepseek-chat', 'deepseek-reasoner', 'deepseek-flash',
    ], false)
  })

  it('every other family, custom ids and the load-balancing stand-in are off', () => {
    expectAll([
      'glm-5.3-flash', 'glm-5.4', 'glm-5.3', 'kimi-k2.5', 'hy3', 'qwen3-max', 'minimax-m2', 'grok-4', 'mistral-large',
      'llama-4-maverick', 'my-custom-model', 'halo-auto',
    ], false)
  })

  it('Bedrock-style ids are off: no shared normaliser for their region and vendor prefix exists', () => {
    expectAll(['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'anthropic.claude-opus-4-1-20250805-v1:0'], false)
  })

  it('ignores case and the routing prefix, and is not changed by a [1m] suffix', () => {
    expect(supportsOnDemandToolLoading('Claude-Sonnet-4-6')).toBe(true)
    expect(supportsOnDemandToolLoading('openrouter/anthropic/claude-sonnet-4-6')).toBe(true)
    expect(supportsOnDemandToolLoading('Claude-Opus-4-8[1M]')).toBe(true)
    for (const id of ['claude-sonnet-4-6', 'claude-sonnet-4.5', 'claude-3-7-sonnet', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'gpt-5.4', 'gemini-3', 'o3', 'o4-mini', 'o30']) {
      expect(supportsOnDemandToolLoading(`${id}[1m]`), id).toBe(supportsOnDemandToolLoading(id))
    }
  })

  it('is off without a model id', () => {
    expectAll([''], false)
    expect(supportsOnDemandToolLoading(undefined)).toBe(false)
    expect(supportsOnDemandToolLoading(null)).toBe(false)
  })
})
