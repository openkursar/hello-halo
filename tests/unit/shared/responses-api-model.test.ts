/**
 * GPT-5.x / GPT-6.x are Responses-first on OpenAI's own API. A user who
 * configures only the common base URL (or the historical
 * `/v1/chat/completions` default) must still reach `/v1/responses`.
 *
 * GPT-4.x and older stay on Chat Completions, and third-party gateways keep
 * whatever endpoint they were configured with — they may not implement
 * `/responses` at all.
 */

import { describe, it, expect } from 'vitest'
import { isResponsesApiModelById } from '../../../src/shared/constants/model-capabilities'
import {
  isNativeOpenAIHost,
  resolveOpenAIWireEndpoint
} from '../../../src/main/openai-compat-router/utils/url'

describe('isResponsesApiModelById', () => {
  it.each([
    'gpt-5',
    'gpt-5.4',
    'gpt-5.6-sol',
    'gpt-6',
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6.2-astra',
    'chat-latest',
    'openai/gpt-6.2-astra',
    'GPT-6.2-ASTRA'
  ])('matches %s', (model) => {
    expect(isResponsesApiModelById(model)).toBe(true)
  })

  it.each([
    'gpt-4o',
    'gpt-4.1',
    'gpt-4-turbo',
    'gpt-4',
    'gpt-60',
    'gpt-5x',
    'o1',
    'o3-mini',
    'claude-sonnet-4-6',
    '',
    undefined,
    null
  ])('does not match %s', (model) => {
    expect(isResponsesApiModelById(model as string | null | undefined)).toBe(false)
  })
})

describe('isNativeOpenAIHost', () => {
  it('recognises api.openai.com only', () => {
    expect(isNativeOpenAIHost('https://api.openai.com/v1/responses')).toBe(true)
    expect(isNativeOpenAIHost('https://api.openai.com/v1/chat/completions')).toBe(true)
    expect(isNativeOpenAIHost('https://openai.example.com/v1')).toBe(false)
    expect(isNativeOpenAIHost('https://api.openai.com.evil.test/v1')).toBe(false)
    expect(isNativeOpenAIHost('not a url')).toBe(false)
  })
})

describe('resolveOpenAIWireEndpoint', () => {
  it('rewrites the default chat endpoint for GPT-5.x/GPT-6.x on the native host', () => {
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-6.2-astra'))
      .toEqual({ url: 'https://api.openai.com/v1/responses', apiType: 'responses', autoResponses: true })
  })

  it('honours a base URL already normalised to /v1/chat/completions', () => {
    // normalizeApiUrl turns https://api.openai.com/v1 into this.
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-5.4'))
      .toEqual({ url: 'https://api.openai.com/v1/responses', apiType: 'responses', autoResponses: true })
  })

  it('leaves an already-Responses endpoint alone but pins apiType', () => {
    const explicit = { url: 'https://api.openai.com/v1/responses', apiType: 'responses' }
    expect(resolveOpenAIWireEndpoint(explicit.url, 'gpt-6')).toEqual(explicit)
    expect(resolveOpenAIWireEndpoint(explicit.url, 'gpt-6', 'chat_completions')).toEqual(explicit)
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-6', 'responses')).toEqual(explicit)
  })

  it('forces apiType over a stale stored chat_completions', () => {
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-6.1-sol', 'chat_completions'))
      .toEqual({ url: 'https://api.openai.com/v1/responses', apiType: 'responses', autoResponses: true })
  })

  it('does not touch GPT-4.x models', () => {
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-4o'))
      .toEqual({ url: 'https://api.openai.com/v1/chat/completions' })
  })

  it('does not rewrite third-party gateways, even for a GPT-6 id', () => {
    expect(resolveOpenAIWireEndpoint('https://gateway.example.com/v1/chat/completions', 'gpt-6.2-astra'))
      .toEqual({ url: 'https://gateway.example.com/v1/chat/completions' })
  })

  it('never rewrites Anthropic passthrough or Kiro sources', () => {
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-6', 'anthropic_passthrough'))
      .toEqual({ url: 'https://api.openai.com/v1/chat/completions' })
    expect(resolveOpenAIWireEndpoint('https://api.openai.com/v1/chat/completions', 'gpt-6', 'kiro'))
      .toEqual({ url: 'https://api.openai.com/v1/chat/completions' })
  })
})
